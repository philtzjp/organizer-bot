import { readFileSync } from "node:fs";

import { beforeEach, describe, expect, it } from "vite-plus/test";

import type { GitHubRequest, GitHubResponse } from "./github.ts";
import { findCheckSuiteTargets, handleEvent, isMergedWithLabel } from "./index.ts";
import type { WebhookEvent } from "./index.ts";
import {
  deleteRefusals,
  mergePullRequest,
  readMergeLabelActor,
  reportRefusal,
  waitForMerge,
} from "./merge.ts";

const conventions_yml = readFileSync(
  new URL("../../../packages/conventions/fixtures/conventions.yml", import.meta.url),
  "utf8",
);
const repo = "/repos/example-org/app";

type Call = { method: string; path: string; body: unknown };

const valid_body = [
  "✳︎ Anthropic Claude Opus 5.5",
  "",
  "## 背景",
  "",
  "- 名前の付け方が場所ごとに違う",
  "",
  "## 作業範囲",
  "",
  "- 命名規則を書いた",
].join("\n");

const default_pull_request = {
  state: "open",
  draft: false,
  title: "docs(docs): 命名規則を追加する",
  body: valid_body,
  user: { login: "alice" },
  head: { ref: "docs/7-naming", sha: "head-sha", repo: { full_name: "example-org/app" } },
  base: { ref: "main", repo: { full_name: "example-org/app", default_branch: "main" } },
};

const createFakeGitHub = (
  overrides: Record<string, GitHubResponse> = {},
): { request: GitHubRequest; calls: Call[] } => {
  const calls: Call[] = [];
  const responses: Record<string, GitHubResponse> = {
    [`GET ${repo}/pulls?state=open&sort=created&direction=asc&per_page=100&page=1`]: {
      status: 200,
      body: [{ ...default_pull_request, number: 7, labels: [{ name: "merge" }] }],
    },
    [`GET ${repo}/pulls/7`]: { status: 200, body: default_pull_request },
    [`GET ${repo}/git/ref/heads/main`]: { status: 200, body: { object: { sha: "base-sha" } } },
    [`GET ${repo}/git/ref/heads/docs%2F7-naming`]: {
      status: 200,
      body: { object: { sha: "head-sha" } },
    },
    [`GET ${repo}/compare/base-sha...head-sha`]: {
      status: 200,
      body: { behind_by: 0, ahead_by: 2 },
    },
    [`GET ${repo}/rules/branches/main`]: {
      status: 200,
      body: [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "verify", integration_id: 15368 }] },
        },
      ],
    },
    [`GET ${repo}/branches/main/protection/required_status_checks`]: { status: 404, body: {} },
    [`GET ${repo}/branches/main/protection/required_pull_request_reviews`]: {
      status: 404,
      body: {},
    },
    [`GET ${repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
      status: 200,
      body: {
        check_runs: [
          { name: "verify", status: "completed", conclusion: "success", app: { id: 15368 } },
        ],
      },
    },
    [`GET ${repo}/commits/head-sha/status`]: { status: 200, body: { statuses: [] } },
    [`GET ${repo}/pulls/7/files?per_page=100&page=1`]: {
      status: 200,
      body: [{ filename: "docs/naming.md" }, { filename: "docs/setup.md" }],
    },
    [`GET ${repo}/contents/.github/conventions.yml`]: { status: 200, body: conventions_yml },
    ["GET /orgs/example-org/memberships/bob"]: {
      status: 200,
      body: { role: "member", state: "active" },
    },
    ["GET /orgs/example-org/memberships/alice"]: {
      status: 200,
      body: { role: "admin", state: "active" },
    },
    [`PUT ${repo}/pulls/7/merge-async`]: {
      status: 202,
      body: { status: "pending", details: { uuid: "merge-uuid" } },
    },
    [`GET ${repo}/pulls/7/merge-async/merge-uuid`]: {
      status: 200,
      body: { status: "merged", sha: "merge-sha" },
    },
    [`POST ${repo}/issues/7/comments`]: { status: 201, body: {} },
    [`GET ${repo}/issues/7/comments?per_page=100&page=1`]: { status: 200, body: [] },
    [`DELETE ${repo}/issues/7/labels/merge`]: { status: 200, body: [] },
    ...overrides,
  };
  const request: GitHubRequest = async (method, path, body) => {
    calls.push({ method, path, body });
    const response = responses[`${method} ${path}`];
    if (response === undefined) {
      throw new Error(`想定していない呼び出し: ${method} ${path}`);
    }
    return response;
  };
  return { request, calls };
};

const target = { owner: "example-org", repository: "app", number: 7, labeled_by: "bob" };

const withPullRequest = (changes: Record<string, unknown>): Record<string, GitHubResponse> => ({
  [`GET ${repo}/pulls/7`]: { status: 200, body: { ...default_pull_request, ...changes } },
});

describe("mergePullRequest", () => {
  let fake: ReturnType<typeof createFakeGitHub>;

  beforeEach(() => {
    fake = createFakeGitHub();
  });

  it("決めた件名で squash のマージを GitHub に頼む", async () => {
    const result = await mergePullRequest(fake.request, target);
    expect(result).toEqual({ status: "pending", uuid: "merge-uuid" });
    const requested = fake.calls.find(
      (call) => call.method === "PUT" && call.path.endsWith("/merge-async"),
    );
    expect(requested?.body).toEqual({
      merge_method: "squash",
      merge_action: "direct_merge",
      commit_title: "merge(docs): 命名規則を追加する",
      commit_message: "",
      sha: "head-sha",
      bypass_rules: true,
    });
  });

  it("件名に #N も Co-authored-by も付けず、本文を空にする", async () => {
    await mergePullRequest(fake.request, target);
    const requested = fake.calls.find(
      (call) => call.method === "PUT" && call.path.endsWith("/merge-async"),
    );
    const body = requested?.body as { commit_title: string; commit_message: string };
    expect(body.commit_title).not.toMatch(/#\d+/);
    expect(body.commit_title).not.toMatch(/co-authored-by/i);
    expect(body.commit_message).toBe("");
  });

  it("ブランチも main も自分では書き換えない", async () => {
    await mergePullRequest(fake.request, target);
    expect(
      fake.calls.some(
        (call) =>
          call.method === "PATCH" || (call.method === "POST" && call.path.includes("/git/")),
      ),
    ).toBe(false);
  });

  it("GitHub がすぐにマージしたら、マージ済みと返す", async () => {
    fake = createFakeGitHub({
      [`PUT ${repo}/pulls/7/merge-async`]: {
        status: 200,
        body: { status: "merged", sha: "merge-sha" },
      },
    });
    expect(await mergePullRequest(fake.request, target)).toEqual({
      status: "merged",
      sha: "merge-sha",
    });
  });

  it("GitHub が受け付けなければ、理由を返す", async () => {
    fake = createFakeGitHub({
      [`PUT ${repo}/pulls/7/merge-async`]: {
        status: 400,
        body: { status: "failed", details: { message: "Pull request is in a draft state" } },
      },
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result.status).toBe("refused");
    expect(result.status === "refused" && result.reasons[0]!.includes("draft")).toBe(true);
  });

  it("複数のディレクトリにまたがる PR は repo を scope にする", async () => {
    fake = createFakeGitHub({
      [`GET ${repo}/pulls/7/files?per_page=100&page=1`]: {
        status: 200,
        body: [{ filename: "docs/naming.md" }, { filename: "README.md" }],
      },
    });
    await mergePullRequest(fake.request, target);
    const requested = fake.calls.find(
      (call) => call.method === "PUT" && call.path.endsWith("/merge-async"),
    );
    expect((requested?.body as { commit_title: string }).commit_title).toBe(
      "merge(repo): 命名規則を追加する",
    );
  });

  it("規約のファイルがないリポジトリでは組織の正本を使う", async () => {
    fake = createFakeGitHub({
      [`GET ${repo}/contents/.github/conventions.yml`]: { status: 404, body: {} },
      ["GET /repos/example-org/.github/contents/conventions.yml"]: {
        status: 200,
        body: conventions_yml,
      },
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result.status).toBe("pending");
  });

  it("規約のファイルがリポジトリにも組織にもなければ書式検査を省き PR のタイトルでマージする", async () => {
    const no_conventions_repo = "/repos/example-org/no-conventions";
    const no_conventions_target = {
      owner: "example-org",
      repository: "no-conventions",
      number: 9,
      labeled_by: "bob",
    };
    const pr = {
      ...default_pull_request,
      number: 9,
      title: "Add feature without conventions",
      body: "plain body",
      head: {
        ref: "feat/no-conventions",
        sha: "head-sha",
        repo: { full_name: "example-org/no-conventions" },
      },
      base: {
        ref: "main",
        repo: { full_name: "example-org/no-conventions", default_branch: "main" },
      },
    };
    fake = createFakeGitHub({
      [`GET ${no_conventions_repo}/pulls/9`]: { status: 200, body: pr },
      [`GET ${no_conventions_repo}/contents/.github/conventions.yml`]: { status: 404, body: {} },
      ["GET /repos/example-org/.github/contents/conventions.yml"]: { status: 404, body: {} },
      [`GET ${no_conventions_repo}/git/ref/heads/main`]: {
        status: 200,
        body: { object: { sha: "base-sha" } },
      },
      [`GET ${no_conventions_repo}/git/ref/heads/feat%2Fno-conventions`]: {
        status: 200,
        body: { object: { sha: "head-sha" } },
      },
      [`GET ${no_conventions_repo}/compare/base-sha...head-sha`]: {
        status: 200,
        body: { behind_by: 0, ahead_by: 1 },
      },
      [`GET ${no_conventions_repo}/rules/branches/main`]: { status: 200, body: [] },
      [`GET ${no_conventions_repo}/branches/main/protection/required_status_checks`]: {
        status: 404,
        body: {},
      },
      [`GET ${no_conventions_repo}/branches/main/protection/required_pull_request_reviews`]: {
        status: 404,
        body: {},
      },
      [`GET ${no_conventions_repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
        status: 200,
        body: { check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] },
      },
      [`GET ${no_conventions_repo}/actions/runs?head_sha=head-sha&per_page=100`]: {
        status: 200,
        body: { workflow_runs: [] },
      },
      [`GET ${no_conventions_repo}/commits/head-sha/status`]: {
        status: 200,
        body: { statuses: [] },
      },
      [`PUT ${no_conventions_repo}/pulls/9/merge-async`]: {
        status: 202,
        body: { status: "pending", details: { uuid: "job-no-conventions" } },
      },
    });
    const result = await mergePullRequest(fake.request, no_conventions_target);
    expect(result).toEqual({ status: "pending", uuid: "job-no-conventions" });
    const requested = fake.calls.find(
      (call) => call.method === "PUT" && call.path === `${no_conventions_repo}/pulls/9/merge-async`,
    );
    expect((requested?.body as { commit_title?: string } | undefined)?.commit_title).toBe(
      "Add feature without conventions",
    );
  });

  it("本文が規約に合っていない PR はマージしない", async () => {
    fake = createFakeGitHub(withPullRequest({ body: "説明だけの本文" }));
    const result = await mergePullRequest(fake.request, target);
    expect(result.status).toBe("refused");
    expect(
      fake.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge-async")),
    ).toBe(false);
  });

  it("Draft の PR はマージしない", async () => {
    fake = createFakeGitHub(withPullRequest({ draft: true }));
    const result = await mergePullRequest(fake.request, target);
    expect(result.status).toBe("refused");
    expect(fake.calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("fork からの PR はマージしない", async () => {
    fake = createFakeGitHub(
      withPullRequest({ head: { ref: "x", sha: "head-sha", repo: { full_name: "someone/hp" } } }),
    );
    const result = await mergePullRequest(fake.request, target);
    expect(result.status).toBe("refused");
  });

  it("タイトルの形が違う PR はマージしない", async () => {
    fake = createFakeGitHub(withPullRequest({ title: "命名規則を追加する" }));
    const result = await mergePullRequest(fake.request, target);
    expect(result.status).toBe("refused");
  });

  it("PR の head がブランチの先頭に追いついていなければマージしない", async () => {
    const stale = createFakeGitHub({
      [`GET ${repo}/git/ref/heads/docs%2F7-naming`]: {
        status: 200,
        body: { object: { sha: "newer-sha" } },
      },
    });
    const result = await mergePullRequest(stale.request, target);
    expect(result.status).toBe("refused");
    expect(
      result.status === "refused" &&
        result.reasons.some((reason) => reason.includes("ブランチの先頭")),
    ).toBe(true);
    expect(
      stale.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge-async")),
    ).toBe(false);
  });

  it("main に追いついていない PR は自動で更新して待機を返す", async () => {
    fake = createFakeGitHub({
      [`GET ${repo}/compare/base-sha...head-sha`]: {
        status: 200,
        body: { behind_by: 1, ahead_by: 2 },
      },
      [`PUT ${repo}/pulls/7/update-branch`]: {
        status: 202,
        body: { message: "Updating pull request branch." },
      },
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result).toEqual({
      status: "waiting",
      reasons: ["main の最新を取り込んで検査の完了を待っている"],
    });
    expect(
      fake.calls.find((call) => call.method === "PUT" && call.path.endsWith("/update-branch"))
        ?.body,
    ).toEqual({ expected_head_sha: "head-sha" });
    expect(
      fake.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge-async")),
    ).toBe(false);
  });

  it("main に追いつかせる更新が失敗した PR は拒否を返す", async () => {
    fake = createFakeGitHub({
      [`GET ${repo}/compare/base-sha...head-sha`]: {
        status: 200,
        body: { behind_by: 1, ahead_by: 2 },
      },
      [`PUT ${repo}/pulls/7/update-branch`]: {
        status: 422,
        body: { message: "merge conflict between base and head" },
      },
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result).toEqual({
      status: "refused",
      reasons: [
        "ブランチを main に追いつかせる更新に失敗した: merge conflict between base and head",
      ],
    });
  });

  it("必須の検査が終わっていない PR は待機を返す", async () => {
    fake = createFakeGitHub({
      [`GET ${repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
        status: 200,
        body: {
          check_runs: [
            { name: "verify", status: "in_progress", conclusion: null, app: { id: 15368 } },
          ],
        },
      },
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result).toEqual({
      status: "waiting",
      reasons: ["必須の検査 verify がまだ終わっていない"],
    });
    expect(
      fake.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge-async")),
    ).toBe(false);
  });

  it("必須の検査が失敗している PR はマージしない", async () => {
    fake = createFakeGitHub({
      [`GET ${repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
        status: 200,
        body: {
          check_runs: [
            { name: "verify", status: "completed", conclusion: "failure", app: { id: 15368 } },
          ],
        },
      },
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result).toEqual({ status: "refused", reasons: ["必須の検査 verify が失敗している"] });
  });

  it("別の App が出した同じ名前の検査は数えない", async () => {
    fake = createFakeGitHub({
      [`GET ${repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
        status: 200,
        body: {
          check_runs: [
            { name: "verify", status: "completed", conclusion: "success", app: { id: 999 } },
          ],
        },
      },
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result).toEqual({
      status: "waiting",
      reasons: ["必須の検査 verify がまだ終わっていない"],
    });
    expect(
      fake.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge-async")),
    ).toBe(false);
  });

  it("検査が実行中でもほかの拒否理由があれば拒否を返す", async () => {
    fake = createFakeGitHub({
      [`GET ${repo}/rules/branches/main`]: {
        status: 200,
        body: [
          {
            type: "required_status_checks",
            parameters: { required_status_checks: [{ context: "verify", integration_id: 15368 }] },
          },
          {
            type: "pull_request",
            parameters: {
              required_approving_review_count: 1,
              dismiss_stale_reviews_on_push: false,
            },
          },
        ],
      },
      [`GET ${repo}/pulls/7/reviews?per_page=100&page=1`]: { status: 200, body: [] },
      [`GET ${repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
        status: 200,
        body: {
          check_runs: [
            { name: "verify", status: "in_progress", conclusion: null, app: { id: 15368 } },
          ],
        },
      },
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result).toEqual({
      status: "refused",
      reasons: ["承認が 1 件要るが、0 件しかない", "必須の検査 verify がまだ終わっていない"],
    });
  });

  it("必須の検査が失敗と実行中の両方のときは拒否を返す", async () => {
    fake = createFakeGitHub({
      [`GET ${repo}/rules/branches/main`]: {
        status: 200,
        body: [
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [
                { context: "lint", integration_id: 15368 },
                { context: "verify", integration_id: 15368 },
              ],
            },
          },
        ],
      },
      [`GET ${repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
        status: 200,
        body: {
          check_runs: [
            { name: "lint", status: "completed", conclusion: "failure", app: { id: 15368 } },
            { name: "verify", status: "in_progress", conclusion: null, app: { id: 15368 } },
          ],
        },
      },
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result).toEqual({
      status: "refused",
      reasons: ["必須の検査 lint が失敗している", "必須の検査 verify がまだ終わっていない"],
    });
  });
});

describe("必須の検査が決まっていないリポジトリ", () => {
  const without_required = (
    runs: { id?: number; name: string; status: string; conclusion: string | null }[],
    workflows: { id?: number; name: string; status: string; conclusion: string | null }[],
    statuses: { context: string; state: string }[] = [],
  ): Record<string, GitHubResponse> => ({
    [`GET ${repo}/rules/branches/main`]: { status: 200, body: [] },
    [`GET ${repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
      status: 200,
      body: { check_runs: runs.map((run) => ({ ...run, app: { id: 15368 } })) },
    },
    [`GET ${repo}/commits/head-sha/status`]: { status: 200, body: { statuses } },
    [`GET ${repo}/actions/runs?head_sha=head-sha&per_page=100`]: {
      status: 200,
      body: { workflow_runs: workflows },
    },
  });

  it("CI がまだ終わっていなければ待機を返す", async () => {
    const fake = createFakeGitHub(
      without_required(
        [{ name: "verify", status: "in_progress", conclusion: null }],
        [{ name: "ci", status: "in_progress", conclusion: null }],
      ),
    );
    const result = await mergePullRequest(fake.request, target);
    expect(result).toEqual({
      status: "waiting",
      reasons: ["検査 verify がまだ終わっていない", "workflow ci がまだ終わっていない"],
    });
    expect(
      fake.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge-async")),
    ).toBe(false);
  });

  it("CI が失敗していればマージしない", async () => {
    const fake = createFakeGitHub(
      without_required(
        [{ name: "verify", status: "completed", conclusion: "failure" }],
        [],
        [{ context: "example-bot/conventions", state: "success" }],
      ),
    );
    expect(await mergePullRequest(fake.request, target)).toEqual({
      status: "refused",
      reasons: ["検査 verify が失敗している"],
    });
  });

  it("旧い名前の conventions のステータスが失敗で残っていても、マージを止めない", async () => {
    const fake = createFakeGitHub(
      without_required(
        [{ name: "verify", status: "completed", conclusion: "success" }],
        [],
        [
          { context: "conventions", state: "success" },
          { context: "organizer-bot/conventions", state: "failure" },
        ],
      ),
    );
    expect(await mergePullRequest(fake.request, target)).toEqual({
      status: "pending",
      uuid: "merge-uuid",
    });
  });

  it("取り消された前の実行は数えず、いちばん新しいものだけを見る", async () => {
    const fake = createFakeGitHub(
      without_required(
        [
          { id: 1, name: "conventions", status: "completed", conclusion: "cancelled" },
          { id: 2, name: "conventions", status: "completed", conclusion: "success" },
        ],
        [
          { id: 10, name: "conventions", status: "completed", conclusion: "cancelled" },
          { id: 11, name: "conventions", status: "completed", conclusion: "success" },
        ],
      ),
    );
    expect(await mergePullRequest(fake.request, target)).toEqual({
      status: "pending",
      uuid: "merge-uuid",
    });
  });

  it("全部が通っていればマージを頼む", async () => {
    const fake = createFakeGitHub(
      without_required(
        [{ name: "verify", status: "completed", conclusion: "success" }],
        [{ name: "ci", status: "completed", conclusion: "success" }],
        [{ context: "example-bot/conventions", state: "success" }],
      ),
    );
    expect(await mergePullRequest(fake.request, target)).toEqual({
      status: "pending",
      uuid: "merge-uuid",
    });
  });

  it("検査と workflow の実行がまだ 0 件でも、PR 向けの workflow があれば開始を待つ", async () => {
    const fake = createFakeGitHub({
      ...without_required([], [], [{ context: "conventions", state: "success" }]),
      [`GET ${repo}/contents/.github/workflows?ref=head-sha`]: {
        status: 200,
        body: [{ name: "ci.yml", path: ".github/workflows/ci.yml", type: "file" }],
      },
      [`GET ${repo}/contents/.github/workflows/ci.yml?ref=head-sha`]: {
        status: 200,
        body: "name: ci\non:\n  pull_request:\n",
      },
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result).toEqual({ status: "waiting", reasons: ["workflow ci がまだ始まっていない"] });
    expect(
      fake.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge-async")),
    ).toBe(false);
  });

  it("検査と workflow の実行が 0 件で、workflow がなければそのままマージを頼む", async () => {
    const fake = createFakeGitHub({
      ...without_required([], [], [{ context: "conventions", state: "success" }]),
      [`GET ${repo}/contents/.github/workflows?ref=head-sha`]: { status: 404, body: {} },
    });
    expect(await mergePullRequest(fake.request, target)).toEqual({
      status: "pending",
      uuid: "merge-uuid",
    });
  });

  it("push や workflow_call 専用の workflow しかなければ待たずにマージを頼む", async () => {
    const fake = createFakeGitHub({
      ...without_required([], []),
      [`GET ${repo}/contents/.github/workflows?ref=head-sha`]: {
        status: 200,
        body: [
          { name: "deploy.yml", path: ".github/workflows/deploy.yml", type: "file" },
          { name: "conventions.yml", path: ".github/workflows/conventions.yml", type: "file" },
        ],
      },
      [`GET ${repo}/contents/.github/workflows/deploy.yml?ref=head-sha`]: {
        status: 200,
        body: "name: deploy\non:\n  push:\n    branches: [main]\n",
      },
      [`GET ${repo}/contents/.github/workflows/conventions.yml?ref=head-sha`]: {
        status: 200,
        body: "name: conventions\non:\n  workflow_call:\n",
      },
    });
    expect(await mergePullRequest(fake.request, target)).toEqual({
      status: "pending",
      uuid: "merge-uuid",
    });
  });

  it("paths 条件に合うファイルを変えた PR では workflow の開始を待ち、対象外なら待たずにマージする", async () => {
    const workflow_yaml = "name: app-ci\non:\n  pull_request:\n    paths:\n      - apps/**\n";
    const base = {
      ...without_required([], []),
      [`GET ${repo}/contents/.github/workflows?ref=head-sha`]: {
        status: 200,
        body: [{ name: "app-ci.yml", path: ".github/workflows/app-ci.yml", type: "file" }],
      },
      [`GET ${repo}/contents/.github/workflows/app-ci.yml?ref=head-sha`]: {
        status: 200,
        body: workflow_yaml,
      },
    };
    const matched = createFakeGitHub({
      ...base,
      [`GET ${repo}/pulls/7/files?per_page=100&page=1`]: {
        status: 200,
        body: [{ filename: "apps/bot/index.ts" }],
      },
    });
    expect(await mergePullRequest(matched.request, target)).toEqual({
      status: "waiting",
      reasons: ["workflow app-ci がまだ始まっていない"],
    });

    const unmatched = createFakeGitHub({
      ...base,
      [`GET ${repo}/pulls/7/files?per_page=100&page=1`]: {
        status: 200,
        body: [{ filename: "docs/naming.md" }],
      },
    });
    expect(await mergePullRequest(unmatched.request, target)).toEqual({
      status: "pending",
      uuid: "merge-uuid",
    });
  });

  it("branches 条件がベースブランチに合わない workflow は待たない", async () => {
    const fake = createFakeGitHub({
      ...without_required([], []),
      [`GET ${repo}/contents/.github/workflows?ref=head-sha`]: {
        status: 200,
        body: [{ name: "release.yml", path: ".github/workflows/release.yml", type: "file" }],
      },
      [`GET ${repo}/contents/.github/workflows/release.yml?ref=head-sha`]: {
        status: 200,
        body: "name: release\non:\n  pull_request:\n    branches:\n      - release/*\n",
      },
    });
    expect(await mergePullRequest(fake.request, target)).toEqual({
      status: "pending",
      uuid: "merge-uuid",
    });
  });
});

describe("waitForMerge", () => {
  const pull_request = { owner: "example-org", repository: "app", number: 7 };
  const no_wait = async (): Promise<void> => {};

  it("マージされたら、マージのコミットを返す", async () => {
    const fake = createFakeGitHub();
    expect(await waitForMerge(fake.request, pull_request, "merge-uuid", 3, no_wait)).toEqual({
      status: "merged",
      sha: "merge-sha",
    });
  });

  it("失敗したら、理由を返す", async () => {
    const fake = createFakeGitHub({
      [`GET ${repo}/pulls/7/merge-async/merge-uuid`]: {
        status: 200,
        body: { status: "failed", details: { message: "Head branch was modified" } },
      },
    });
    expect(await waitForMerge(fake.request, pull_request, "merge-uuid", 3, no_wait)).toEqual({
      status: "failed",
      message: "Head branch was modified",
    });
  });

  it("決めた回数で終わらなければ、まだ終わっていないと返す", async () => {
    const fake = createFakeGitHub({
      [`GET ${repo}/pulls/7/merge-async/merge-uuid`]: {
        status: 200,
        body: { status: "pending", details: { uuid: "merge-uuid" } },
      },
    });
    expect(await waitForMerge(fake.request, pull_request, "merge-uuid", 3, no_wait)).toEqual({
      status: "pending",
    });
    expect(fake.calls.filter((call) => call.path.endsWith("/merge-async/merge-uuid")).length).toBe(
      3,
    );
  });
});

describe("isMergedWithLabel", () => {
  const event = (changes: Record<string, unknown>, labels = [{ name: "merge" }]): WebhookEvent => ({
    action: "closed",
    installation: { id: 1 },
    sender: { login: "example-bot[bot]" },
    repository: { name: "app", owner: { login: "example-org" } },
    pull_request: {
      number: 7,
      state: "closed",
      title: "t",
      body: null,
      user: { login: "alice" },
      head: { sha: "head-sha" },
      base: { ref: "main" },
      labels,
      merged: true,
      ...changes,
    },
  });

  it("merge ラベルの付いた PR がマージされたイベントを扱う", () => {
    expect(isMergedWithLabel("pull_request", event({}))).toBe(true);
  });

  it("マージされずに閉じた PR は扱わない", () => {
    expect(isMergedWithLabel("pull_request", event({ merged: false }))).toBe(false);
  });

  it("merge ラベルのない PR は扱わない", () => {
    expect(isMergedWithLabel("pull_request", event({}, []))).toBe(false);
  });
});

describe("reportRefusal", () => {
  it("理由をコメントし、ラベルを外す", async () => {
    const fake = createFakeGitHub();
    await reportRefusal(fake.request, target, ["PR が Draft のまま"]);
    const comment = fake.calls.find(
      (call) => call.method === "POST" && call.path.endsWith("/comments"),
    );
    const body = (comment?.body as { body: string }).body;
    expect(body.startsWith("✳︎ example-bot\n\n")).toBe(true);
    expect(body).toContain("- PR が Draft のまま");
    expect(
      fake.calls.some((call) => call.method === "DELETE" && call.path.endsWith("/labels/merge")),
    ).toBe(true);
  });

  const comments = {
    [`GET ${repo}/issues/7/comments?per_page=100&page=1`]: {
      status: 200,
      body: [
        {
          id: 1,
          body: "✳︎ example-bot\n\n<!-- example-bot:merge-refusal -->\n次の理由でマージしませんでした。",
          user: { login: "example-bot[bot]" },
        },
        {
          id: 2,
          body: "✳︎ example-bot\n\n次の理由でマージしませんでした。直してから",
          user: { login: "example-bot[bot]" },
        },
        {
          id: 3,
          body: "次の理由でマージしませんでした。と bot に言われた",
          user: { login: "alice" },
        },
      ],
    },
    [`DELETE ${repo}/issues/comments/1`]: { status: 204, body: null },
    [`DELETE ${repo}/issues/comments/2`]: { status: 404, body: {} },
  };

  it("前に断ったコメントを消してから、新しいコメントを 1 つ置く", async () => {
    const fake = createFakeGitHub(comments);
    await reportRefusal(fake.request, target, ["PR が Draft のまま"]);
    const deleted = fake.calls
      .filter((call) => call.method === "DELETE" && call.path.includes("/issues/comments/"))
      .map((call) => call.path);
    expect(deleted).toEqual([`${repo}/issues/comments/1`, `${repo}/issues/comments/2`]);
    const deleted_at = fake.calls.findIndex(
      (call) => call.method === "DELETE" && call.path.includes("/issues/comments/"),
    );
    const posted_at = fake.calls.findIndex(
      (call) => call.method === "POST" && call.path.endsWith("/comments"),
    );
    expect(deleted_at).toBeLessThan(posted_at);
    const body = (fake.calls[posted_at]?.body as { body: string }).body;
    expect(body).toContain("<!-- example-bot:merge-refusal -->");
  });
});

describe("deleteRefusals", () => {
  it("ボットが書いた断ったコメントだけを消し、人のコメントには触らない", async () => {
    const fake = createFakeGitHub({
      [`GET ${repo}/issues/7/comments?per_page=100&page=1`]: {
        status: 200,
        body: [
          {
            id: 1,
            body: "<!-- example-bot:merge-refusal -->",
            user: { login: "example-bot[bot]" },
          },
          {
            id: 4,
            body: "✳︎ example-bot\n\nフッターを取り除きました",
            user: { login: "example-bot[bot]" },
          },
          { id: 3, body: "次の理由でマージしませんでした。", user: { login: "alice" } },
        ],
      },
      [`DELETE ${repo}/issues/comments/1`]: { status: 204, body: null },
    });
    await deleteRefusals(fake.request, target);
    const deleted = fake.calls.filter((call) => call.method === "DELETE").map((call) => call.path);
    expect(deleted).toEqual([`${repo}/issues/comments/1`]);
  });
});

describe("承認の条件", () => {
  const rules_with_approval = (dismiss_stale: boolean): Record<string, GitHubResponse> => ({
    [`GET ${repo}/rules/branches/main`]: {
      status: 200,
      body: [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "verify", integration_id: 15368 }] },
        },
        {
          type: "pull_request",
          parameters: {
            required_approving_review_count: 1,
            dismiss_stale_reviews_on_push: dismiss_stale,
          },
        },
      ],
    },
  });
  const reviews = (items: unknown[]): Record<string, GitHubResponse> => ({
    [`GET ${repo}/pulls/7/reviews?per_page=100&page=1`]: { status: 200, body: items },
  });

  it("必要な数の承認があればマージする", async () => {
    const fake = createFakeGitHub({
      ...rules_with_approval(false),
      ...reviews([{ user: { login: "bob" }, state: "APPROVED", commit_id: "old-sha" }]),
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result.status).toBe("pending");
  });

  it("承認がなければマージしない", async () => {
    const fake = createFakeGitHub({
      ...rules_with_approval(false),
      ...reviews([{ user: { login: "bob" }, state: "COMMENTED", commit_id: "head-sha" }]),
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result).toEqual({ status: "refused", reasons: ["承認が 1 件要るが、0 件しかない"] });
  });

  it("PR を出した人の承認は数えない", async () => {
    const fake = createFakeGitHub({
      ...rules_with_approval(false),
      ...reviews([{ user: { login: "alice" }, state: "APPROVED", commit_id: "head-sha" }]),
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result.status).toBe("refused");
  });

  it("承認のあとに変更要求を出した人の承認は数えない", async () => {
    const fake = createFakeGitHub({
      ...rules_with_approval(false),
      ...reviews([
        { user: { login: "bob" }, state: "APPROVED", commit_id: "head-sha" },
        { user: { login: "bob" }, state: "CHANGES_REQUESTED", commit_id: "head-sha" },
      ]),
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result.status).toBe("refused");
  });

  it("新しい push で古い承認を無効にするルールでは、古いコミットへの承認を数えない", async () => {
    const fake = createFakeGitHub({
      ...rules_with_approval(true),
      ...reviews([{ user: { login: "bob" }, state: "APPROVED", commit_id: "old-sha" }]),
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result.status).toBe("refused");
  });
});

describe("owner がラベルを付けた PR", () => {
  const approval_rules: Record<string, GitHubResponse> = {
    [`GET ${repo}/rules/branches/main`]: {
      status: 200,
      body: [
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "verify", integration_id: 15368 }] },
        },
        {
          type: "pull_request",
          parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: false },
        },
      ],
    },
  };

  it("承認がなくてもマージする", async () => {
    const fake = createFakeGitHub(approval_rules);
    const result = await mergePullRequest(fake.request, { ...target, labeled_by: "alice" });
    expect(result.status).toBe("pending");
    expect(fake.calls.some((call) => call.path.includes("/reviews"))).toBe(false);
  });

  it("owner でない人がラベルを付けたら承認を確かめる", async () => {
    const fake = createFakeGitHub({
      ...approval_rules,
      [`GET ${repo}/pulls/7/reviews?per_page=100&page=1`]: { status: 200, body: [] },
    });
    const result = await mergePullRequest(fake.request, target);
    expect(result).toEqual({ status: "refused", reasons: ["承認が 1 件要るが、0 件しかない"] });
  });

  it("owner がラベルを付けても、必須の検査が失敗していればマージしない", async () => {
    const fake = createFakeGitHub({
      ...approval_rules,
      [`GET ${repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
        status: 200,
        body: {
          check_runs: [
            { name: "verify", status: "completed", conclusion: "failure", app: { id: 15368 } },
          ],
        },
      },
    });
    const result = await mergePullRequest(fake.request, { ...target, labeled_by: "alice" });
    expect(result.status).toBe("refused");
  });

  it("ラベルを付けた人がわからないときは owner 扱いせず承認を確かめる", async () => {
    const fake = createFakeGitHub({
      ...approval_rules,
      [`GET ${repo}/pulls/7/reviews?per_page=100&page=1`]: { status: 200, body: [] },
    });
    const result = await mergePullRequest(fake.request, {
      owner: target.owner,
      repository: target.repository,
      number: target.number,
    });
    expect(result).toEqual({ status: "refused", reasons: ["承認が 1 件要るが、0 件しかない"] });
    expect(fake.calls.some((call) => call.path.includes("/memberships/"))).toBe(false);
  });
});

describe("readMergeLabelActor", () => {
  const pull_request = { owner: "example-org", repository: "app", number: 7 };

  it("現在の merge ラベルを最後に付けた人の login を返す", async () => {
    const fake = createFakeGitHub({
      [`GET ${repo}/issues/7/events?per_page=100&page=1`]: {
        status: 200,
        body: [
          { event: "labeled", actor: { login: "alice" }, label: { name: "merge" } },
          { event: "unlabeled", actor: { login: "example-bot[bot]" }, label: { name: "merge" } },
          { event: "labeled", actor: { login: "bob" }, label: { name: "merge" } },
          { event: "labeled", actor: { login: "alice" }, label: { name: "docs" } },
        ],
      },
    });
    expect(await readMergeLabelActor(fake.request, pull_request)).toBe("bob");
  });

  it("merge ラベルが外れたあとの履歴しかないか actor が空なら undefined を返す", async () => {
    const unlabeled = createFakeGitHub({
      [`GET ${repo}/issues/7/events?per_page=100&page=1`]: {
        status: 200,
        body: [
          { event: "labeled", actor: { login: "alice" }, label: { name: "merge" } },
          { event: "unlabeled", actor: { login: "alice" }, label: { name: "merge" } },
        ],
      },
    });
    expect(await readMergeLabelActor(unlabeled.request, pull_request)).toBeUndefined();

    const missing_actor = createFakeGitHub({
      [`GET ${repo}/issues/7/events?per_page=100&page=1`]: {
        status: 200,
        body: [{ event: "labeled", actor: null, label: { name: "merge" } }],
      },
    });
    expect(await readMergeLabelActor(missing_actor.request, pull_request)).toBeUndefined();
  });
});

describe("handleEvent のマージ待機と check_suite", () => {
  const base_event = {
    installation: { id: 1 },
    repository: { name: "app", owner: { login: "example-org" } },
  };
  const labeled_event = (sender = "bob"): WebhookEvent => ({
    ...base_event,
    action: "labeled",
    sender: { login: sender },
    label: { name: "merge" },
    pull_request: {
      number: 7,
      state: "open",
      title: default_pull_request.title,
      body: valid_body,
      user: { login: "alice" },
      head: { sha: "head-sha" },
      base: { ref: "main" },
      labels: [{ name: "merge" }],
    },
  });
  const check_suite_event = (overrides: Partial<WebhookEvent> = {}): WebhookEvent => ({
    ...base_event,
    action: "completed",
    sender: { login: "github-actions[bot]" },
    check_suite: {
      head_sha: "head-sha",
      status: "completed",
      conclusion: "success",
      pull_requests: [
        {
          number: 7,
          head: { sha: "head-sha", repo: { url: "https://api.github.com/repos/example-org/app" } },
          base: { ref: "main", repo: { url: "https://api.github.com/repos/example-org/app" } },
        },
      ],
    },
    ...overrides,
  });
  const open_merged_labeled_pr = {
    ...default_pull_request,
    number: 7,
    labels: [{ name: "merge" }],
  };

  it("merge ラベル付与時に検査が実行中だけのときはコメントもラベル削除もしない", async () => {
    const fake = createFakeGitHub({
      [`GET ${repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
        status: 200,
        body: {
          check_runs: [
            { name: "verify", status: "in_progress", conclusion: null, app: { id: 15368 } },
          ],
        },
      },
    });
    await handleEvent(fake.request, "pull_request", labeled_event());
    expect(
      fake.calls.some((call) => call.method === "POST" && call.path.endsWith("/comments")),
    ).toBe(false);
    expect(
      fake.calls.some((call) => call.method === "DELETE" && call.path.endsWith("/labels/merge")),
    ).toBe(false);
    expect(
      fake.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge-async")),
    ).toBe(false);
  });

  it("merge ラベル付与時に検査失敗などの拒否理由があればコメントしてラベルを外す", async () => {
    const fake = createFakeGitHub({
      [`GET ${repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
        status: 200,
        body: {
          check_runs: [
            { name: "verify", status: "completed", conclusion: "failure", app: { id: 15368 } },
          ],
        },
      },
    });
    await handleEvent(fake.request, "pull_request", labeled_event());
    expect(
      fake.calls.some((call) => call.method === "POST" && call.path.endsWith("/comments")),
    ).toBe(true);
    expect(
      fake.calls.some((call) => call.method === "DELETE" && call.path.endsWith("/labels/merge")),
    ).toBe(true);
  });

  it("check_suite の completed を受けたとき、merge ラベル付き PR の全条件を満たせばマージして片付ける", async () => {
    const fake = createFakeGitHub({
      [`GET ${repo}/pulls/7`]: { status: 200, body: open_merged_labeled_pr },
      [`GET ${repo}/issues/7/events?per_page=100&page=1`]: {
        status: 200,
        body: [{ event: "labeled", actor: { login: "bob" }, label: { name: "merge" } }],
      },
    });
    await handleEvent(fake.request, "check_suite", check_suite_event());
    expect(
      fake.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge-async")),
    ).toBe(true);
    expect(
      fake.calls.some((call) => call.method === "DELETE" && call.path.endsWith("/labels/merge")),
    ).toBe(true);
    expect(
      fake.calls.some((call) => call.method === "POST" && call.path.endsWith("/comments")),
    ).toBe(false);
  });

  it("check_suite.pull_requests が空でも commits/<sha>/pulls から対象 PR を探してマージする", async () => {
    const fake = createFakeGitHub({
      [`GET ${repo}/commits/head-sha/pulls?per_page=100&page=1`]: {
        status: 200,
        body: [open_merged_labeled_pr],
      },
      [`GET ${repo}/pulls/7`]: { status: 200, body: open_merged_labeled_pr },
      [`GET ${repo}/issues/7/events?per_page=100&page=1`]: {
        status: 200,
        body: [{ event: "labeled", actor: { login: "bob" }, label: { name: "merge" } }],
      },
    });
    await handleEvent(
      fake.request,
      "check_suite",
      check_suite_event({ check_suite: { head_sha: "head-sha", pull_requests: [] } }),
    );
    expect(
      fake.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge-async")),
    ).toBe(true);
  });

  it("check_suite の completed を受けたとき、検査が失敗していればコメントしてラベルを外す", async () => {
    const fake = createFakeGitHub({
      [`GET ${repo}/pulls/7`]: { status: 200, body: open_merged_labeled_pr },
      [`GET ${repo}/issues/7/events?per_page=100&page=1`]: {
        status: 200,
        body: [{ event: "labeled", actor: { login: "bob" }, label: { name: "merge" } }],
      },
      [`GET ${repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
        status: 200,
        body: {
          check_runs: [
            { name: "verify", status: "completed", conclusion: "failure", app: { id: 15368 } },
          ],
        },
      },
    });
    await handleEvent(fake.request, "check_suite", check_suite_event());
    expect(
      fake.calls.some((call) => call.method === "POST" && call.path.endsWith("/comments")),
    ).toBe(true);
    expect(
      fake.calls.some((call) => call.method === "DELETE" && call.path.endsWith("/labels/merge")),
    ).toBe(true);
    expect(
      fake.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge-async")),
    ).toBe(false);
  });

  it("check_suite の completed でも別の必須検査が実行中ならコメントせずラベルを残す", async () => {
    const fake = createFakeGitHub({
      [`GET ${repo}/pulls/7`]: { status: 200, body: open_merged_labeled_pr },
      [`GET ${repo}/issues/7/events?per_page=100&page=1`]: {
        status: 200,
        body: [{ event: "labeled", actor: { login: "bob" }, label: { name: "merge" } }],
      },
      [`GET ${repo}/rules/branches/main`]: {
        status: 200,
        body: [
          {
            type: "required_status_checks",
            parameters: {
              required_status_checks: [
                { context: "lint", integration_id: 15368 },
                { context: "verify", integration_id: 15368 },
              ],
            },
          },
        ],
      },
      [`GET ${repo}/commits/head-sha/check-runs?per_page=100&page=1`]: {
        status: 200,
        body: {
          check_runs: [
            { name: "lint", status: "completed", conclusion: "success", app: { id: 15368 } },
            { name: "verify", status: "in_progress", conclusion: null, app: { id: 15368 } },
          ],
        },
      },
    });
    await handleEvent(fake.request, "check_suite", check_suite_event());
    expect(
      fake.calls.some((call) => call.method === "POST" && call.path.endsWith("/comments")),
    ).toBe(false);
    expect(
      fake.calls.some((call) => call.method === "DELETE" && call.path.endsWith("/labels/merge")),
    ).toBe(false);
    expect(
      fake.calls.some((call) => call.method === "PUT" && call.path.endsWith("/merge-async")),
    ).toBe(false);
  });

  it("check_suite の owner 判定は sender ではなく merge ラベルを付けた人を使う", async () => {
    const approval_rules: Record<string, GitHubResponse> = {
      [`GET ${repo}/rules/branches/main`]: {
        status: 200,
        body: [
          {
            type: "required_status_checks",
            parameters: { required_status_checks: [{ context: "verify", integration_id: 15368 }] },
          },
          {
            type: "pull_request",
            parameters: {
              required_approving_review_count: 1,
              dismiss_stale_reviews_on_push: false,
            },
          },
        ],
      },
      [`GET ${repo}/pulls/7`]: { status: 200, body: open_merged_labeled_pr },
    };

    const owner_labeled = createFakeGitHub({
      ...approval_rules,
      [`GET ${repo}/issues/7/events?per_page=100&page=1`]: {
        status: 200,
        body: [{ event: "labeled", actor: { login: "alice" }, label: { name: "merge" } }],
      },
    });
    await handleEvent(
      owner_labeled.request,
      "check_suite",
      check_suite_event({ sender: { login: "bob" } }),
    );
    expect(
      owner_labeled.calls.some(
        (call) => call.method === "PUT" && call.path.endsWith("/merge-async"),
      ),
    ).toBe(true);

    const member_labeled = createFakeGitHub({
      ...approval_rules,
      [`GET ${repo}/issues/7/events?per_page=100&page=1`]: {
        status: 200,
        body: [{ event: "labeled", actor: { login: "bob" }, label: { name: "merge" } }],
      },
      [`GET ${repo}/pulls/7/reviews?per_page=100&page=1`]: { status: 200, body: [] },
    });
    await handleEvent(
      member_labeled.request,
      "check_suite",
      check_suite_event({ sender: { login: "alice" } }),
    );
    expect(
      member_labeled.calls.some(
        (call) => call.method === "PUT" && call.path.endsWith("/merge-async"),
      ),
    ).toBe(false);
    expect(
      member_labeled.calls.some(
        (call) => call.method === "POST" && call.path.endsWith("/comments"),
      ),
    ).toBe(true);
    expect(
      member_labeled.calls.some(
        (call) => call.method === "DELETE" && call.path.endsWith("/labels/merge"),
      ),
    ).toBe(true);
  });

  it("check_suite の completed 以外や、対象外の PR は処理しない", async () => {
    const requested = createFakeGitHub();
    await handleEvent(requested.request, "check_suite", check_suite_event({ action: "requested" }));
    expect(requested.calls.length).toBe(0);

    const targets_fake = createFakeGitHub({
      [`GET ${repo}/commits/head-sha/pulls?per_page=100&page=1`]: {
        status: 200,
        body: [
          {
            number: 1,
            state: "closed",
            head: { sha: "head-sha", repo: { full_name: "example-org/app" } },
            labels: [{ name: "merge" }],
          },
          {
            number: 2,
            state: "open",
            head: { sha: "head-sha", repo: { full_name: "example-org/app" } },
            labels: [],
          },
          {
            number: 3,
            state: "open",
            head: { sha: "newer-sha", repo: { full_name: "example-org/app" } },
            labels: [{ name: "merge" }],
          },
          {
            number: 4,
            state: "open",
            head: { sha: "head-sha", repo: { full_name: "fork/app" } },
            labels: [{ name: "merge" }],
          },
          {
            number: 5,
            state: "open",
            head: { sha: "head-sha", repo: { full_name: "example-org/app" } },
            labels: [{ name: "merge" }],
          },
        ],
      },
    });
    const targets = await findCheckSuiteTargets(
      targets_fake.request,
      check_suite_event({ check_suite: { head_sha: "head-sha", pull_requests: [] } }),
    );
    expect(targets).toEqual([{ owner: "example-org", repository: "app", number: 5 }]);
  });
});
